import { describe, expect, it } from 'vitest';
import { groupContextQuery } from '../src/services/group-context.js';

describe('group context activation', () => {
  it('prepares task-bearing topic headers and configured triggers, but not native controls', () => {
    expect(groupContextQuery('/t 整理刚才的讨论')).toBe('整理刚才的讨论');
    expect(groupContextQuery('/topic 整理刚才的讨论')).toBe('整理刚才的讨论');
    expect(groupContextQuery('/solve 整理刚才的讨论', { configuredTrigger: true, renderedPrompt: '请整理刚才的讨论' })).toBe('请整理刚才的讨论');
    expect(groupContextQuery('/compact')).toBeUndefined();
    // A bare @mention still prepares background (empty query), unlike a command.
    expect(groupContextQuery('')).toBe('');
    expect(groupContextQuery('   ')).toBe('');
    expect(groupContextQuery('/context-sharing off')).toBeUndefined();
  });
});
