import { describe, expect, it } from 'vitest';
import {
  cliHasNoRawPassthroughSurface,
  cliSupportsCompactAction,
  narrowFramedPassthroughCommands,
} from '../src/core/passthrough-commands.js';
import { minimaxCompactQueueSuppressesPromptReady } from '../src/core/inject-queue-policy.js';
import { rewriteFreeLoopCompactPrompt } from '../src/services/freeloop-compact.js';

describe('FreeLoop proactive /compact support', () => {
  it('enables compact card action and narrow /compact route without exposing raw TUI passthrough', () => {
    expect(cliHasNoRawPassthroughSurface('freeloop')).toBe(true);
    expect(cliSupportsCompactAction('freeloop')).toBe(true);
    expect(narrowFramedPassthroughCommands('freeloop')).toEqual(['/compact']);
    expect(minimaxCompactQueueSuppressesPromptReady('freeloop', [{ content: '/compact' }])).toBe(true);
  });

  it('rewrites /compact and /compact <focus> into a FreeHand proactive transcript.json reminder', () => {
    const bare = rewriteFreeLoopCompactPrompt('/compact');
    expect(bare).toContain('[context-management]');
    expect(bare).toContain('transcript.json');
    expect(bare).toContain('function_call');
    expect(bare).not.toContain('Preserve details relevant to this focus');

    const focused = rewriteFreeLoopCompactPrompt('  /COMPACT   focus on auth flow  ');
    expect(focused).toContain('Preserve details relevant to this focus: focus on auth flow');

    expect(rewriteFreeLoopCompactPrompt('normal message')).toBe('normal message');
    expect(rewriteFreeLoopCompactPrompt('/compactness test')).toBe('/compactness test');
  });
});
