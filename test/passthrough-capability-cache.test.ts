/**
 * Regression for R3 blocker 2: the passthrough capability resolution used to
 * call the uncached synchronous `createCliAdapterSync` on every list read.
 * Pi / oh-my-pi constructors run synchronous `resolveCommand` shell probes
 * (multiple login/interactive shells with spawnSync timeouts) per construction,
 * and one inbound slash message drove ~16 probes across routing + classification.
 * The static capability lists are now memoized per cliId + transport, so a
 * routing/classification sequence constructs each adapter set at most once.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const createSyncMock = vi.hoisted(() => vi.fn());

vi.mock('../src/adapters/cli/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/cli/registry.js')>();
  return {
    ...actual,
    createCliAdapterSync: (...args: unknown[]) => createSyncMock(...args),
  };
});

import {
  resolvePassthroughCommands,
  classifyBlockedPassthroughCommand,
  classifyPassthroughRequiresArgs,
  __testOnly_resetPassthroughCapabilityCache,
} from '../src/core/command-handler.js';

const fakeAdapter = {
  defaultPassthroughCommands: ['/goal'],
  excludedPassthroughCommands: ['/usage'],
  passthroughCommandsRequiringArgs: ['/model'],
};

describe('passthrough capability cache (sync adapter probe amplification)', () => {
  beforeEach(() => {
    createSyncMock.mockReset();
    createSyncMock.mockReturnValue(fakeAdapter);
    __testOnly_resetPassthroughCapabilityCache();
  });

  it('constructs the adapter once per cliId+transport across repeated routing/classification calls', () => {
    // Mirror one inbound message's resolution fan-out, repeated 3 times.
    for (let i = 0; i < 3; i += 1) {
      resolvePassthroughCommands(undefined, 'pi');
      classifyBlockedPassthroughCommand('/usage', undefined, 'pi');
      classifyPassthroughRequiresArgs('/model', '/model', undefined, 'pi');
    }
    // Without the memo each of the list reads would construct a fresh Pi
    // adapter (4 synchronous shell probes each); the cache builds once.
    expect(createSyncMock).toHaveBeenCalledTimes(1);
    expect(createSyncMock.mock.calls[0]?.[0]).toBe('pi');

    // A different transport selects the ACP adapter capability set → one more.
    resolvePassthroughCommands(undefined, 'antigravity', true, 'acp');
    expect(createSyncMock).toHaveBeenCalledTimes(2);
    expect(createSyncMock.mock.calls[1]?.[0]).toBe('antigravity');
    expect(createSyncMock.mock.calls[1]?.[2]).toEqual({ antigravityTransport: 'acp' });

    // Cached lists still drive the effective set and classifications.
    const piSet = resolvePassthroughCommands(undefined, 'pi');
    expect(piSet.has('/goal')).toBe(true);
    expect(piSet.has('/usage')).toBe(false); // fake excluded list deletes the builtin
    expect(classifyBlockedPassthroughCommand('/usage', undefined, 'pi')).toMatchObject({
      kind: 'excluded_by_adapter', cmd: '/usage', cliId: 'pi',
    });
    expect(classifyPassthroughRequiresArgs('/model', '/model', undefined, 'pi')).toMatchObject({
      kind: 'requires_args', cmd: '/model', cliId: 'pi',
    });
    // Further calls do not reconstruct.
    resolvePassthroughCommands(undefined, 'pi');
    classifyBlockedPassthroughCommand('/usage', undefined, 'pi');
    expect(createSyncMock).toHaveBeenCalledTimes(2);
  });

  it('keeps terminal and ACP capability caches separate for antigravity', () => {
    resolveAdapterExcludedLike('antigravity', 'terminal');
    resolveAdapterExcludedLike('antigravity', 'acp');
    resolveAdapterExcludedLike('antigravity', 'terminal');
    expect(createSyncMock).toHaveBeenCalledTimes(2);
  });
});

// Exercise the excluded-list resolver through the public classifier path with
// an explicit transport (kept local to avoid importing the non-exported helper).
function resolveAdapterExcludedLike(cliId: string, transport: 'terminal' | 'acp') {
  return classifyBlockedPassthroughCommand('/usage', undefined, cliId, transport);
}
