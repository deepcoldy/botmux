/**
 * Personal-assistant mode always withholds the bot's app secret from the
 * sandbox (sandboxWithholdBotSecret): the parsed bot config carries the flag
 * and the per-session decision honours it, so send / history / quoted go
 * through the host relay.
 */
import { describe, expect, it } from 'vitest';
import { sandboxWithholdsBotSecret } from '../src/adapters/cli/sandbox-mode.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';

function parse(entry: Record<string, unknown>) {
  return parseBotConfigsFromText(
    JSON.stringify([{ larkAppId: 'app_assist_001', larkAppSecret: 'secret', cliId: 'claude-code', ...entry }]),
  )[0]!;
}

describe('assistantMode implies sandboxWithholdBotSecret', () => {
  it('parsed config carries the flag when assistantMode is on, not otherwise', () => {
    expect(parse({ sandbox: true, assistantMode: true }).sandboxWithholdBotSecret).toBe(true);
    expect(parse({ sandbox: true }).sandboxWithholdBotSecret).toBeUndefined();
  });

  it('per-session decision is on for an assistant-mode oncall bot even without the explicit flag', () => {
    expect(sandboxWithholdsBotSecret({ sandbox: true, assistantMode: true }, undefined)).toBe(true);
    expect(sandboxWithholdsBotSecret({ sandbox: 'oncall', assistantMode: true }, undefined)).toBe(true);
    // still only for the allowlist sandbox
    expect(sandboxWithholdsBotSecret({ sandbox: 'scratch', assistantMode: true }, undefined)).toBe(false);
    expect(sandboxWithholdsBotSecret({ sandbox: true }, undefined)).toBe(false);
  });
});
