import { describe, expect, it } from 'vitest';
import { isNonHumanResourceSender } from '../src/utils/lark-sender.js';

describe('resource sender classification', () => {
  it.each([
    [{ senderType: 'app' }],
    [{ senderType: 'bot' }],
    [{ senderType: 'user', senderIsBot: true }],
    [{ senderType: undefined, senderOpenId: 'ou_self', selfBotOpenId: 'ou_self' }],
    [{ senderType: undefined, senderAppId: 'cli_app' }],
  ])('classifies %j as non-human', identity => {
    expect(isNonHumanResourceSender(identity)).toBe(true);
  });

  it.each([
    [{ senderType: 'user' }],
    [{ senderType: undefined }],
    [{ senderType: '', senderOpenId: 'ou_user', selfBotOpenId: 'ou_other' }],
  ])('keeps %j on the human/unknown fallback path', identity => {
    expect(isNonHumanResourceSender(identity)).toBe(false);
  });
});
