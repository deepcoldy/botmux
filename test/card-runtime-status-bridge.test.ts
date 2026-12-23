import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardStreamStore, type CardStreamBinding } from '../src/services/card-stream-store.js';
import { CardRuntimeStatusBridge, type CardRuntimeLabelSanitizer } from '../src/services/card-runtime-status-bridge.js';
import { sanitizeLocalAddressText } from '../src/im/lark/local-address-policy.js';

const binding: CardStreamBinding = {
  sessionId: 'sid_runtime',
  larkAppId: 'cli_app',
  chatId: 'oc_chat',
  messageId: 'om_card',
};

async function harness(run: (input: {
  bridge: CardRuntimeStatusBridge;
  streamId: string;
  updates: any[];
  patches: any[];
  updateContent: ReturnType<typeof vi.fn>;
  patchElement: ReturnType<typeof vi.fn>;
  streams: CardStreamStore;
  dir: string;
}) => Promise<void>, sanitizeLabel?: CardRuntimeLabelSanitizer): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-card-runtime-'));
  try {
    const streams = new CardStreamStore(dir);
    const opened = await streams.open(binding, 'card_1', async () => undefined);
    const updates: any[] = [];
    const patches: any[] = [];
    const updateContent = vi.fn(async input => { updates.push(input); });
    const patchElement = vi.fn(async input => { patches.push(input); });
    const bridge = new CardRuntimeStatusBridge(dir, streams, {
      updateContent,
      patchElement,
    }, sanitizeLabel ?? (label => label));
    await run({ bridge, streamId: opened.record.streamId, updates, patches, updateContent, patchElement, streams, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('CardRuntimeStatusBridge', () => {
  it('drives text + animated/static image from real runtime status and deduplicates repeats', async () => harness(async ({ bridge, streamId, updates, patches }) => {
    await bridge.bind({
      streamId,
      authority: binding,
      statusElementId: 'status_badge',
      imageElementId: 'loader_img',
      activeImageKey: 'img_active_12345678',
      inactiveImageKey: 'img_inactive_12345678',
      labels: { working: '正在执行', stalled: '可能卡住' },
    });

    expect(await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'working' })).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      elementId: 'status_badge',
      content: "<text_tag color='blue'>正在执行</text_tag>",
      sequence: 2,
    });
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      elementId: 'loader_img',
      partialElement: { img_key: 'img_active_12345678' },
      sequence: 3,
    });

    expect(await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'working' })).toBe(false);
    expect(updates).toHaveLength(1);
    expect(patches).toHaveLength(1);

    expect(await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'stalled' })).toBe(true);
    expect(updates.at(-1)).toMatchObject({
      content: "<text_tag color='orange'>可能卡住</text_tag>",
      sequence: 4,
    });
    expect(patches.at(-1)).toMatchObject({
      partialElement: { img_key: 'img_inactive_12345678' },
      sequence: 5,
    });
  }));

  it('stops the loader and removes the binding so later screen updates are inert', async () => harness(async ({ bridge, streamId, updates, patches }) => {
    await bridge.bind({
      streamId,
      authority: binding,
      statusElementId: 'status_badge',
      imageElementId: 'loader_img',
      activeImageKey: 'img_active_12345678',
      inactiveImageKey: 'img_inactive_12345678',
    });
    expect(await bridge.unbind(streamId, binding)).toBe(true);
    expect(patches.at(-1)).toMatchObject({ partialElement: { img_key: 'img_inactive_12345678' } });
    expect(await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'working' })).toBe(false);
    expect(updates).toHaveLength(0);
  }));

  it('removes a stale runtime binding even when the provider rejects the final inactive image patch', async () => harness(async ({ bridge, streamId, updates, patchElement }) => {
    await bridge.bind({
      streamId,
      authority: binding,
      statusElementId: 'status_badge',
      imageElementId: 'loader_img',
      activeImageKey: 'img_active_12345678',
      inactiveImageKey: 'img_inactive_12345678',
    });
    await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'working' });
    patchElement.mockRejectedValueOnce(new Error('card streaming timeout'));
    await expect(bridge.unbind(streamId, binding)).rejects.toThrow('card streaming timeout');
    expect(await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'idle' })).toBe(false);
    expect(updates).toHaveLength(1);
  }));

  it('coalesces a burst and publishes only the first and newest queued statuses', async () => harness(async ({
    bridge,
    streamId,
    updates,
    updateContent,
  }) => {
    await bridge.bind({
      streamId,
      authority: binding,
      statusElementId: 'status_badge',
      imageElementId: 'loader_img',
      activeImageKey: 'img_active_12345678',
      inactiveImageKey: 'img_inactive_12345678',
    });
    let markFirstEntered!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    updateContent.mockImplementationOnce(async input => {
      updates.push(input);
      markFirstEntered();
      await firstGate;
    });

    const first = bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'working' });
    await firstEntered;
    const second = bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'analyzing' });
    const third = bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'limited' });
    releaseFirst();
    await Promise.all([first, second, third]);

    expect(updates.map(update => update.content)).toEqual([
      "<text_tag color='blue'>执行中</text_tag>",
      "<text_tag color='orange'>等待额度</text_tag>",
    ]);
  }));

  it('deletes a stale runtime binding after the stream reaches a terminal state', async () => harness(async ({
    bridge,
    streamId,
    updates,
    streams,
    dir,
  }) => {
    await bridge.bind({
      streamId,
      authority: binding,
      statusElementId: 'status_badge',
      imageElementId: 'loader_img',
      activeImageKey: 'img_active_12345678',
      inactiveImageKey: 'img_inactive_12345678',
    });
    await streams.finish(streamId, binding, async () => undefined);

    expect(await bridge.publish({
      sessionId: binding.sessionId,
      larkAppId: binding.larkAppId,
      status: 'working',
    })).toBe(false);
    expect(readdirSync(join(dir, 'card-runtime-status')).filter(name => name.endsWith('.json'))).toEqual([]);
    expect(updates).toHaveLength(0);
  }));

  it('moves an existing runtime binding to the replacement stream', async () => harness(async ({ bridge, streamId, updates, streams }) => {
    await bridge.bind({
      streamId,
      authority: binding,
      statusElementId: 'status_badge',
      imageElementId: 'loader_img',
      activeImageKey: 'img_active_12345678',
      inactiveImageKey: 'img_inactive_12345678',
    });
    const moved = await streams.reanchor(
      streamId,
      binding,
      { ...binding, messageId: 'om_card_2', anchorTurnId: 'turn_2' },
      'card_2',
      async () => undefined,
    );
    expect(await bridge.reanchor(streamId, moved.current.streamId, binding)).toBe(true);
    expect(await bridge.publish({ sessionId: binding.sessionId, larkAppId: binding.larkAppId, status: 'working' })).toBe(true);
    expect(updates.at(-1)).toMatchObject({ cardId: 'card_2', elementId: 'status_badge' });
  }));

  it('retries partial provider failures before advancing the presentation cursor', async () => {
    await harness(async ({ bridge, streamId, updates, updateContent, patchElement }) => {
      const workingLabel = '/opt/app/runtime-working.log';
      const idleLabel = '/opt/app/runtime-idle.log';
      await bridge.bind({
        streamId,
        authority: binding,
        statusElementId: 'status_badge',
        imageElementId: 'loader_img',
        activeImageKey: 'img_active_12345678',
        inactiveImageKey: 'img_inactive_12345678',
        labels: { working: workingLabel, idle: idleLabel },
      });
      const publish = (status: 'working' | 'idle') => bridge.publish({
        sessionId: binding.sessionId,
        larkAppId: binding.larkAppId,
        status,
      });

      updateContent.mockRejectedValueOnce(new Error('content provider unavailable'));
      await expect(publish('working')).rejects.toThrow('content provider unavailable');
      expect(updates).toHaveLength(0);
      expect(await publish('working')).toBe(true);
      expect(updates).toHaveLength(1);
      expect(await publish('working')).toBe(false);

      patchElement.mockRejectedValueOnce(new Error('image provider unavailable'));
      await expect(publish('idle')).rejects.toThrow('image provider unavailable');
      expect(updates).toHaveLength(2);
      expect(await publish('idle')).toBe(true);
      expect(updates).toHaveLength(3);
      expect(await publish('idle')).toBe(false);
      expect(JSON.stringify(updates)).not.toContain(workingLabel);
      expect(JSON.stringify(updates)).not.toContain(idleLabel);
    }, label => sanitizeLocalAddressText(label, {}));
  });

  it('repaints legacy labels under the current policy without losing dedup or the original text', async () => {
    let enabled = true;
    await harness(async ({ bridge, streamId, updates, streams, dir }) => {
      const rawLabel = '/opt/app/runtime-label.log';
      await bridge.bind({
        streamId,
        authority: binding,
        statusElementId: 'status_badge',
        imageElementId: 'loader_img',
        activeImageKey: 'img_active_12345678',
        inactiveImageKey: 'img_inactive_12345678',
        labels: { working: rawLabel },
      });
      const recordPath = join(dir, 'card-runtime-status', readdirSync(join(dir, 'card-runtime-status'))
        .find(name => name.endsWith('.json'))!);
      const legacy = JSON.parse(readFileSync(recordPath, 'utf8'));
      // Pre-upgrade records could already have published a raw label. They have
      // no presentation cursor, so an unchanged status must still self-heal.
      legacy.lastStatus = 'working';
      legacy.lastImageKey = 'img_active_12345678';
      delete legacy.lastLabel;
      writeFileSync(recordPath, JSON.stringify(legacy));
      const publish = () => bridge.publish({
        sessionId: binding.sessionId,
        larkAppId: binding.larkAppId,
        status: 'working',
      });

      enabled = false;
      expect(await publish()).toBe(false);
      expect(updates).toHaveLength(0);

      enabled = true;
      expect(await publish()).toBe(true);
      expect(updates).toHaveLength(1);
      expect(updates[0].content).not.toContain(rawLabel);
      expect(updates[0].content).toContain('【内部文件】');
      expect(await publish()).toBe(false);
      expect(updates).toHaveLength(1);

      enabled = false;
      expect(await publish()).toBe(true);
      expect(updates).toHaveLength(2);
      expect(updates.at(-1).content).toContain(rawLabel);
      expect(await publish()).toBe(false);

      enabled = true;
      expect(await publish()).toBe(true);
      expect(updates).toHaveLength(3);
      expect(updates.at(-1).content).not.toContain(rawLabel);
      expect(await publish()).toBe(false);
      const persisted = JSON.parse(readFileSync(recordPath, 'utf8'));
      expect(persisted.labels.working).toBe(rawLabel);
      expect(persisted.lastLabel).not.toContain(rawLabel);

      const moved = await streams.reanchor(
        streamId,
        binding,
        { ...binding, messageId: 'om_card_2', anchorTurnId: 'turn_2' },
        'card_2',
        async () => undefined,
      );
      expect(await bridge.reanchor(streamId, moved.current.streamId, binding)).toBe(true);
      expect(await publish()).toBe(true);
      expect(updates.at(-1)).toMatchObject({ cardId: 'card_2', elementId: 'status_badge' });
      expect(updates.at(-1).content).not.toContain(rawLabel);
      expect(await publish()).toBe(false);
    }, label => sanitizeLocalAddressText(label, enabled ? {} : { disabled: true }));
  });
});
