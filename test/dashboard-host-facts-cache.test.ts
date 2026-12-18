import { describe, expect, it } from 'vitest';
import type { ScratchCapability } from '../src/adapters/backend/scratch-capability.js';
import { createDashboardHostFacts } from '../src/dashboard/host-facts.js';

const capability = (summary: ScratchCapability['summary']): ScratchCapability => ({
  platform: 'linux', summary, undecided: [], submountsReadOnly: false, autoInstall: false,
});

describe('dashboard host facts', () => {
  it('shares the host-wide scratch probe for the configured TTL', () => {
    let now = 0;
    let probes = 0;
    const facts = createDashboardHostFacts({
      now: () => now,
      scratchTtlMs: 100,
      probeScratch: () => capability(++probes === 1 ? 'all' : 'none'),
    });
    expect(facts.scratchCapability().summary).toBe('all');
    expect(facts.scratchCapability().summary).toBe('all');
    expect(probes).toBe(1);
    now = 101;
    expect(facts.scratchCapability().summary).toBe('none');
    expect(probes).toBe(2);
  });

  it('reuses resolv.conf only while file metadata is unchanged', () => {
    let text = 'nameserver 10.0.0.1\n';
    let mtimeMs = 1;
    let reads = 0;
    const facts = createDashboardHostFacts({
      probeScratch: () => capability('all'),
      readFile: () => { reads++; return text; },
      stat: () => ({ dev: 1, ino: 2, size: text.length, mtimeMs, ctimeMs: mtimeMs }),
    });
    expect(facts.hostDnsServers()).toEqual(['10.0.0.1']);
    expect(facts.hostDnsServers()).toEqual(['10.0.0.1']);
    expect(reads).toBe(1);

    text = 'nameserver 10.0.0.2\n';
    mtimeMs++;
    expect(facts.hostDnsServers()).toEqual(['10.0.0.2']);
    expect(reads).toBe(2);
  });

  it('does not negatively cache a missing resolver file', () => {
    let present = false;
    const facts = createDashboardHostFacts({
      probeScratch: () => capability('all'),
      stat: () => {
        if (!present) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { dev: 1, ino: 2, size: 21, mtimeMs: 1, ctimeMs: 1 };
      },
      readFile: () => 'nameserver 10.0.0.3\n',
    });
    expect(facts.hostDnsServers()).toEqual([]);
    present = true;
    expect(facts.hostDnsServers()).toEqual(['10.0.0.3']);
  });
});
