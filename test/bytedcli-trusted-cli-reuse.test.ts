import { describe, expect, it } from 'vitest';
import { reuseBytedcliTrustedCli, type BytedcliTrustedCli } from '../src/core/bytedcli-broker-process.js';

function snapshot(stillCurrent = () => true): BytedcliTrustedCli {
  return Object.freeze({ executable: '/trusted/node', path: '/usr/bin:/bin', version: '0.199.0', stillCurrent });
}
describe('trusted CLI reuse', () => {
  it('reuses a completed discovery while checking the frozen code on every use', async () => {
    let probes = 0, checks = 0, current = true;
    const cli = snapshot(() => { checks++; return current; });
    const trusted = reuseBytedcliTrustedCli(async () => { probes++; return cli; });
    const signal = new AbortController().signal;
    expect(await trusted(signal)).toBe(cli);
    const before = checks;
    expect(await trusted(signal)).toBe(cli);
    expect(checks).toBeGreaterThan(before);
    expect(probes).toBe(1);
    current = false;
    await expect(trusted(signal)).rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(probes).toBe(1);
  });
  it('does not let a cancelled discovery poison another request or the reusable snapshot', async () => {
    const first = new AbortController(), second = new AbortController();
    let releaseFirst!: (cli: BytedcliTrustedCli) => void, releaseSecond!: (cli: BytedcliTrustedCli) => void;
    const trusted = reuseBytedcliTrustedCli(signal => new Promise(resolve => {
      if (signal === first.signal) releaseFirst = resolve;
      else releaseSecond = resolve;
    }));
    const a = trusted(first.signal).catch(error => error), b = trusted(second.signal);
    first.abort();
    const cli = snapshot(); releaseSecond(cli);
    expect(await b).toBe(cli);
    releaseFirst(snapshot()); expect(await a).toMatchObject({ code: 'cancelled' });
    expect(await trusted(new AbortController().signal)).toBe(cli);
  });
  it('refuses an aborted request before probing and after a snapshot is cached', async () => {
    let probes = 0;
    const trusted = reuseBytedcliTrustedCli(async () => { probes++; return snapshot(); });
    const cancelled = new AbortController(); cancelled.abort();
    await expect(trusted(cancelled.signal)).rejects.toMatchObject({ code: 'cancelled' });
    expect(probes).toBe(0);
    await trusted(new AbortController().signal);
    await expect(trusted(cancelled.signal)).rejects.toMatchObject({ code: 'cancelled' });
    expect(probes).toBe(1);
  });
  it('does not cache failed discovery or code that changed during discovery', async () => {
    let attempt = 0;
    const cli = snapshot();
    const trusted = reuseBytedcliTrustedCli(async () => {
      if (++attempt === 1) throw Object.assign(new Error('fixture'), { code: 'timeout' });
      return attempt === 2 ? snapshot(() => false) : cli;
    });
    const signal = new AbortController().signal;
    await expect(trusted(signal)).rejects.toMatchObject({ code: 'timeout' });
    await expect(trusted(signal)).rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(await trusted(signal)).toBe(cli);
  });
});
