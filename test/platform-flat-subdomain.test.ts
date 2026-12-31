import { describe, it, expect } from 'vitest';
import {
  normalizePlatformSubdomainSeparator,
  platformMachineAuthorityForBinding,
  platformMachineBaseUrlForBinding,
  platformTerminalBaseUrlForBinding,
} from '../src/platform/machine-url.js';

describe('platform flat machine subdomain URL derivation', () => {
  it('defaults to nested "." separator when omitted', () => {
    const binding = { platformUrl: 'https://botmux.inner.vicoo.ai', machineId: 'feedfacefeedface' };
    expect(platformMachineBaseUrlForBinding(binding)).toBe('https://m-feedfacefeedface.botmux.inner.vicoo.ai');
    expect(platformTerminalBaseUrlForBinding(binding)).toBe('https://t-feedfacefeedface.botmux.inner.vicoo.ai');
    expect(platformMachineAuthorityForBinding(binding, 'dashboard')).toBe('m-feedfacefeedface.botmux.inner.vicoo.ai');
    expect(platformMachineAuthorityForBinding(binding, 'terminal')).toBe('t-feedfacefeedface.botmux.inner.vicoo.ai');
  });

  it('builds flat "-" sibling subdomains for 3+ label platform hosts', () => {
    const binding = {
      platformUrl: 'https://botmux.inner.vicoo.ai',
      machineId: 'feedfacefeedface',
      subdomainSeparator: '-' as const,
    };
    expect(platformMachineBaseUrlForBinding(binding)).toBe('https://m-feedfacefeedface-botmux.inner.vicoo.ai');
    expect(platformTerminalBaseUrlForBinding(binding)).toBe('https://t-feedfacefeedface-botmux.inner.vicoo.ai');
    expect(platformMachineAuthorityForBinding(binding, 'dashboard')).toBe('m-feedfacefeedface-botmux.inner.vicoo.ai');
    expect(platformMachineAuthorityForBinding(binding, 'terminal')).toBe('t-feedfacefeedface-botmux.inner.vicoo.ai');
  });

  it('preserves explicit non-default ports in flat mode', () => {
    const binding = {
      platformUrl: 'https://botmux.example.test:8443',
      machineId: 'feedfacefeedface',
      subdomainSeparator: '-' as const,
    };
    expect(platformMachineBaseUrlForBinding(binding)).toBe('https://m-feedfacefeedface-botmux.example.test:8443');
    expect(platformTerminalBaseUrlForBinding(binding)).toBe('https://t-feedfacefeedface-botmux.example.test:8443');
  });

  it('falls back to "." for 2-label apex hosts, localhost, and IPs', () => {
    expect(normalizePlatformSubdomainSeparator('-', 'https://example.com')).toBeUndefined();
    expect(normalizePlatformSubdomainSeparator('-', 'http://localhost:8080')).toBeUndefined();
    expect(normalizePlatformSubdomainSeparator('-', 'http://192.168.1.10:8080')).toBeUndefined();
    expect(platformMachineBaseUrlForBinding({
      platformUrl: 'https://example.com',
      machineId: 'feedfacefeedface',
      subdomainSeparator: '-',
    })).toBe('https://m-feedfacefeedface.example.com');
  });

  it('rejects flat labels exceeding the 63-octet DNS limit', () => {
    const longHost = `https://${'a'.repeat(50)}.inner.vicoo.ai`;
    expect(platformMachineBaseUrlForBinding({
      platformUrl: longHost,
      machineId: 'feedfacefeedface',
      subdomainSeparator: '-',
    })).toBeNull();
  });
});
