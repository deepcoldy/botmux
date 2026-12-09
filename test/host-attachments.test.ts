import { afterEach, describe, expect, it } from 'vitest';
import { getAttachmentsDir, getHostAttachmentsDir, hostAttachmentsRoot, ATTACHMENTS_ROOT_ENV } from '../src/core/attachment-path.js';

const previous = process.env[ATTACHMENTS_ROOT_ENV];
afterEach(() => {
  if (previous === undefined) delete process.env[ATTACHMENTS_ROOT_ENV];
  else process.env[ATTACHMENTS_ROOT_ENV] = previous;
});

describe('host-only attachment storage roots', () => {
  it('separates host downloads from the shared writable bucket by default', () => {
    delete process.env[ATTACHMENTS_ROOT_ENV];
    expect(hostAttachmentsRoot({}, '/data/core')).toBe('/data/core/host-attachments');
    expect(getHostAttachmentsDir('app', 'om_host')).toMatch(/\/host-attachments\/app\/om_host$/);
    expect(getAttachmentsDir('app', 'om_shared')).toMatch(/\/attachments\/app\/om_shared$/);
  });

  it('keeps both roots on the existing relay override for quoted host transfers', () => {
    process.env[ATTACHMENTS_ROOT_ENV] = '/tmp/relay-attachments';
    expect(hostAttachmentsRoot(process.env, '/data/core')).toBe('/tmp/relay-attachments');
    expect(getHostAttachmentsDir('app', 'om_host')).toBe('/tmp/relay-attachments/app/om_host');
    expect(getAttachmentsDir('app', 'om_shared')).toBe('/tmp/relay-attachments/app/om_shared');
  });

  it('keeps assistant owners in separate host-only buckets', () => {
    process.env[ATTACHMENTS_ROOT_ENV] = '/tmp/relay-attachments';
    const owner = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    expect(getHostAttachmentsDir('app', 'om_host', owner)).toBe(`/tmp/relay-attachments/app/u/${owner}/om_host`);
  });
});
