import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  closeSocket,
  closeWorker,
  flushScrollFrames,
  FORGED_INPUT,
  FORGED_INPUT_HEX,
  openViewSocket,
  READ_ONLY_SCROLL_SESSION_BUDGET,
  readTextIfPresent,
  sendScroll,
  startReadOnlyScrollWorker,
  waitForStableOccurrenceCount,
  WHEEL_UP,
  WHEEL_UP_HEX,
} from './helpers/worker-terminal-scroll-harness.js';

describe('worker read-only terminal remote scroll', () => {
  it('forwards one legal read-only scroll frame for an OpenCode opt-in view socket', async () => {
    const harness = await startReadOnlyScrollWorker('opencode');
    const ws = await openViewSocket(harness);

    writeFileSync(harness.inputLog, '');
    sendScroll(ws);

    const count = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX, { minimumCount: 1 });
    expect(count).toBe(1);

    closeSocket(ws);
    closeWorker(harness.child);
  }, 120_000);

  it('forwards one legal read-only scroll frame to Pi fullscreen mode', async () => {
    const harness = await startReadOnlyScrollWorker('pi');
    const ws = await openViewSocket(harness);

    writeFileSync(harness.inputLog, '');
    sendScroll(ws);

    const count = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX, { minimumCount: 1 });
    expect(count).toBe(1);

    closeSocket(ws);
    closeWorker(harness.child);
  }, 120_000);

  it('forwards one legal read-only scroll frame to CodeM alternate-screen mode', async () => {
    const harness = await startReadOnlyScrollWorker('codem');
    const ws = await openViewSocket(harness);

    writeFileSync(harness.inputLog, '');
    sendScroll(ws);
    ws.send(JSON.stringify({ type: 'input', data: FORGED_INPUT }));

    const count = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX, { minimumCount: 1 });
    expect(count).toBe(1);
    expect(readTextIfPresent(harness.inputLog)).not.toContain(FORGED_INPUT_HEX);

    closeSocket(ws);
    closeWorker(harness.child);
  }, 120_000);

  it('bounds repeated read-only scroll frames from one view socket by the session budget', async () => {
    const harness = await startReadOnlyScrollWorker('opencode', undefined, { fixedScrollWindow: true });
    const ws = await openViewSocket(harness);

    writeFileSync(harness.inputLog, '');
    for (let i = 0; i < READ_ONLY_SCROLL_SESSION_BUDGET + 8; i += 1) sendScroll(ws);
    await flushScrollFrames(ws);

    const count = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX, {
      minimumCount: READ_ONLY_SCROLL_SESSION_BUDGET,
    });
    expect(count).toBe(READ_ONLY_SCROLL_SESSION_BUDGET);

    closeSocket(ws);
    closeWorker(harness.child);
  }, 120_000);

  it('shares the read-only scroll budget across multiple view sockets in one session', async () => {
    const harness = await startReadOnlyScrollWorker('opencode', undefined, { fixedScrollWindow: true });
    const firstWs = await openViewSocket(harness);
    const secondWs = await openViewSocket(harness);

    writeFileSync(harness.inputLog, '');
    for (let i = 0; i < READ_ONLY_SCROLL_SESSION_BUDGET + 4; i += 1) {
      sendScroll(firstWs);
      sendScroll(secondWs);
    }
    await flushScrollFrames(firstWs, secondWs);

    const count = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX, {
      minimumCount: READ_ONLY_SCROLL_SESSION_BUDGET,
    });
    expect(count).toBe(READ_ONLY_SCROLL_SESSION_BUDGET);

    harness.advanceScrollWindow();
    sendScroll(secondWs);
    const resumed = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX, {
      minimumCount: READ_ONLY_SCROLL_SESSION_BUDGET + 1,
    });
    expect(resumed).toBe(READ_ONLY_SCROLL_SESSION_BUDGET + 1);

    closeSocket(firstWs);
    closeSocket(secondWs);
    closeWorker(harness.child);
  }, 120_000);

  it('keeps rejecting forged read-only input frames on a view socket', async () => {
    const harness = await startReadOnlyScrollWorker('opencode');
    const ws = await openViewSocket(harness);

    writeFileSync(harness.inputLog, '');
    ws.send(JSON.stringify({ type: 'input', data: WHEEL_UP }));
    ws.send(JSON.stringify({ type: 'input', data: FORGED_INPUT }));

    const scrollCount = await waitForStableOccurrenceCount(harness.inputLog, WHEEL_UP_HEX);
    expect(scrollCount).toBe(0);
    expect(readTextIfPresent(harness.inputLog)).not.toContain(FORGED_INPUT_HEX);

    closeSocket(ws);
    closeWorker(harness.child);
  }, 120_000);
});
