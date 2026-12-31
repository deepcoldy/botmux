import { describe, it, expect } from 'vitest';
import {
  normalizePlatformSubdomainSeparator,
  platformMachineAuthorityForBinding,
  platformMachineBaseUrlForBinding,
  platformTerminalBaseUrlForBinding,
} from '../src/platform/machine-url.js';

describe('platform flat machine subdomain URL derivation', () => {
  it('defaults to nested "." separator when omitted', () => {
    const binding = { platformUrl: 'https://botmux.internal.example.com', machineId: 'feedfacefeedface' };
    expect(platformMachineBaseUrlForBinding(binding)).toBe('https://m-feedfacefeedface.botmux.internal.example.com');
    expect(platformTerminalBaseUrlForBinding(binding)).toBe('https://t-feedfacefeedface.botmux.internal.example.com');
    expect(platformMachineAuthorityForBinding(binding, 'dashboard')).toBe('m-feedfacefeedface.botmux.internal.example.com');
    expect(platformMachineAuthorityForBinding(binding, 'terminal')).toBe('t-feedfacefeedface.botmux.internal.example.com');
  });

  it('builds flat "-" sibling subdomains for 3+ label platform hosts', () => {
    const binding = {
      platformUrl: 'https://botmux.internal.example.com',
      machineId: 'feedfacefeedface',
      subdomainSeparator: '-' as const,
    };
    expect(platformMachineBaseUrlForBinding(binding)).toBe('https://m-feedfacefeedface-botmux.internal.example.com');
    expect(platformTerminalBaseUrlForBinding(binding)).toBe('https://t-feedfacefeedface-botmux.internal.example.com');
    expect(platformMachineAuthorityForBinding(binding, 'dashboard')).toBe('m-feedfacefeedface-botmux.internal.example.com');
    expect(platformMachineAuthorityForBinding(binding, 'terminal')).toBe('t-feedfacefeedface-botmux.internal.example.com');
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
    const longHost = `https://${'a'.repeat(50)}.internal.example.com`;
    expect(platformMachineBaseUrlForBinding({
      platformUrl: longHost,
      machineId: 'feedfacefeedface',
      subdomainSeparator: '-',
    })).toBeNull();
  });
});
