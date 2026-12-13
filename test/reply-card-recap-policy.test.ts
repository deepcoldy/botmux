import { describe, expect, it } from 'vitest';
import {
  canonicalSandboxWire,
  replyCardRecapDefaultOn,
  replyCardRecapIsolated,
  resolveReplyCardRecap,
  resolveSessionReplyCardRecap,
} from '../src/services/reply-card-recap-policy.js';

const ordinary = { cliId: 'claude-code' } as const;

describe('reply card recap isolation policy', () => {
  it.each([
    ['ordinary', ordinary, true],
    ['legacy boolean sandbox', { ...ordinary, sandbox: true }, false],
    ['oncall sandbox', { ...ordinary, sandbox: 'oncall' }, false],
    ['scratch sandbox', { ...ordinary, sandbox: 'scratch' }, false],
    ['legacy readIsolation', { ...ordinary, readIsolation: true }, false],
    ['credential-isolated Claude', { ...ordinary, credentialsSourceDir: '/accounts/b' }, false],
    ['legacy omitted cliId credential source', { credentialsSourceDir: '/accounts/b' }, false],
    ['unsupported CLI credential field remains ineffective', { cliId: 'codex', credentialsSourceDir: '/accounts/b' }, true],
  ])('%s resolves the absence default without changing explicit values', (_name, cfg, defaultOn) => {
    expect(replyCardRecapDefaultOn(cfg)).toBe(defaultOn);
    expect(resolveReplyCardRecap(cfg)).toBe(defaultOn);
    expect(resolveReplyCardRecap({ ...cfg, replyCardRecap: true })).toBe(true);
    expect(resolveReplyCardRecap({ ...cfg, replyCardRecap: false })).toBe(false);
  });

  it.each(['1', 'oncall', 'scratch'])('BOTMUX_SANDBOX=%s forces the isolated default', envValue => {
    expect(replyCardRecapIsolated(ordinary, envValue)).toBe(true);
    expect(resolveReplyCardRecap(ordinary, envValue)).toBe(false);
    expect(resolveReplyCardRecap({ ...ordinary, replyCardRecap: true }, envValue)).toBe(true);
  });

  it('an inactive env value neither forces isolation nor disables configured isolation', () => {
    expect(resolveReplyCardRecap(ordinary, '0')).toBe(true);
    expect(resolveReplyCardRecap({ ...ordinary, sandbox: 'oncall' }, 'false')).toBe(false);
  });

  it('fails closed to the isolated default for an invalid global sandbox value', () => {
    expect(resolveReplyCardRecap(ordinary, 'typo')).toBe(false);
    expect(resolveReplyCardRecap({ ...ordinary, replyCardRecap: true }, 'typo')).toBe(true);
  });

  it('combines bot and frozen launch isolation without losing incomplete init messages', () => {
    const isolated = { ...ordinary, sandbox: 'oncall' } as const;
    expect(resolveSessionReplyCardRecap(isolated, { cliId: 'claude-code' })).toBe(false);
    expect(resolveSessionReplyCardRecap(ordinary, { cliId: 'claude-code', sandbox: 'oncall' })).toBe(false);
    expect(resolveSessionReplyCardRecap(isolated, { cliId: 'claude-code', sandbox: false })).toBe(false);
    expect(resolveSessionReplyCardRecap(ordinary, { cliId: 'claude-code', sandbox: false })).toBe(true);
    expect(resolveSessionReplyCardRecap({ ...isolated, replyCardRecap: true }, { cliId: 'claude-code' })).toBe(true);
    expect(resolveSessionReplyCardRecap({ ...ordinary, replyCardRecap: false }, { cliId: 'claude-code' })).toBe(false);
  });
});

describe('canonicalSandboxWire', () => {
  it.each([
    [undefined, false], [false, false], ['off', false], ['', false], ['typo', false],
    [true, true], ['oncall', true], ['scratch', 'scratch'],
  ])('maps %j to parser wire form %j', (raw, expected) => {
    expect(canonicalSandboxWire(raw)).toBe(expected);
  });
});
