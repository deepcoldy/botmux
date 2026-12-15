import { describe, expect, it } from 'vitest';
import {
  cliHasNoRawPassthroughSurface,
  cliSupportsCompactAction,
  narrowFramedPassthroughCommands,
} from '../src/core/passthrough-commands.js';
import { minimaxCompactQueueSuppressesPromptReady } from '../src/core/inject-queue-policy.js';
import { rewriteOnlyLoopsCompactPrompt } from '../src/services/onlyloops-compact.js';

describe('OnlyLoops proactive /compact support', () => {
  it('enables compact card action and narrow /compact route without exposing raw TUI passthrough', () => {
    expect(cliHasNoRawPassthroughSurface('onlyloops')).toBe(true);
    expect(cliSupportsCompactAction('onlyloops')).toBe(true);
    expect(narrowFramedPassthroughCommands('onlyloops')).toEqual(['/compact']);
    expect(minimaxCompactQueueSuppressesPromptReady('onlyloops', [{ content: '/compact' }])).toBe(true);
  });

  it('rewrites /compact and /compact <focus> into a FreeHand proactive transcript.json reminder', () => {
    const bare = rewriteOnlyLoopsCompactPrompt('/compact');
    expect(bare).toContain('[context-management]');
    expect(bare).toContain('transcript.json');
    expect(bare).toContain('function_call');
    expect(bare).not.toContain('Preserve details relevant to this focus');

    const focused = rewriteOnlyLoopsCompactPrompt('  /COMPACT   focus on auth flow  ');
    expect(focused).toContain('Preserve details relevant to this focus: focus on auth flow');

    expect(rewriteOnlyLoopsCompactPrompt('normal message')).toBe('normal message');
    expect(rewriteOnlyLoopsCompactPrompt('/compactness test')).toBe('/compactness test');
  });
});
