import { describe, expect, it } from 'vitest';
import {
  parseBotSteerDirective,
  withBotSteerDirective,
} from '../src/core/bot-steer-directive.js';

describe('parseBotSteerDirective', () => {
  it('consumes a standalone leading directive', () => {
    expect(parseBotSteerDirective('@steer\nadjust the current task')).toEqual({
      requested: true,
      content: 'adjust the current task',
    });
  });

  it('consumes an inline directive after a leading recipient line', () => {
    expect(parseBotSteerDirective('@TargetBot（coder）\n\n@steer use the new API')).toEqual({
      requested: true,
      content: '@TargetBot（coder）\n\nuse the new API',
    });
  });

  it('consumes a directive after recipient mentions on the same line', () => {
    expect(parseBotSteerDirective('@TargetBot @steer fix it')).toEqual({
      requested: true,
      content: '@TargetBot fix it',
    });
    expect(parseBotSteerDirective('@TargetBot @Other @STEER\nuse the new API')).toEqual({
      requested: true,
      content: '@TargetBot @Other\nuse the new API',
    });
  });

  it('strips mention display names that contain spaces before the same-line directive', () => {
    expect(parseBotSteerDirective('@Claude Code @steer fix it', ['Claude Code'])).toEqual({
      requested: true,
      content: '@Claude Code fix it',
    });
    expect(parseBotSteerDirective('@Code Review Bot @Claude Code @steer', ['Claude Code', 'Code Review Bot'])).toEqual({
      requested: true,
      content: '@Code Review Bot @Claude Code',
    });
    // Without the mention list a spaced name is not a mention token.
    expect(parseBotSteerDirective('@Claude Code @steer fix it').requested).toBe(false);
  });

  it('does not treat prose or a similar handle as a directive', () => {
    for (const content of [
      'please explain @steer behavior',
      '@steering\nkeep queued',
      '@TargetBot @steering keep queued',
      '@TargetBot please @steer later',
      'normal bot-to-bot message',
    ]) {
      expect(parseBotSteerDirective(content)).toEqual({ requested: false, content });
    }
  });

  it('adds the directive idempotently for sender-side convenience flags', () => {
    expect(withBotSteerDirective('adjust the current task'))
      .toBe('@steer\nadjust the current task');
    expect(withBotSteerDirective('@steer adjust the current task'))
      .toBe('@steer adjust the current task');
  });
});
