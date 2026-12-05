import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_TRUSTED_DELIVERY_FILE_BYTES,
  MAX_TRUSTED_DELIVERY_TOTAL_BYTES,
  parseTrustedResultDelivery,
} from '../src/core/plugins/mcp/trusted-result-delivery.js';
import { PluginResultArtifactStore } from '../src/core/plugins/mcp/result-artifact-store.js';
import { deliverProtectedResult } from '../src/services/protected-result-delivery.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { placeProtectedResultImages } from '../src/services/protected-result-images.js';
import { buildCanonicalFinalReplyCard, buildImageCardElements } from '../src/im/lark/md-card.js';

// Inert 1x1 image; no model or business/query fixture is involved.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const roots: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'logical-attachment-')); roots.push(home);
  const outbound = join(home, 'outbound'); mkdirSync(outbound);
  writeFileSync(join(outbound, 'opaque-a.png'), png);
  writeFileSync(join(outbound, 'opaque-b.png'), png);
  writeFileSync(join(outbound, 'opaque-c.png'), png);
  const parse = (files: unknown[], markdown = 'BEFORE\n\n![preview](outputs/预览%20one.png)\n\nAFTER') =>
    parseTrustedResultDelivery({ schemaVersion: 1, deliveryId: 'delivery_logical_name',
      readPolicy: 'receipt-only', markdown, files }, home);
  return { home, outbound, parse };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('logical names through custody and shared image assembly', () => {
  it('keeps a logical reference in place through snapshot, artifact storage and protected delivery', async () => {
    const f = fixture();
    const delivery = f.parse([
      { path: 'opaque-a.png', name: '预览 one.png' },
      { path: 'opaque-b.png', name: 'unreferenced.png' },
    ]);
    expect(delivery.files?.[0].name).toBe('预览 one.png');
    expect(delivery.files?.[0].sourcePath).toBe(realpathSync(join(f.outbound, 'opaque-a.png')));
    // Alias cannot redirect the frozen bytes to another file.
    writeFileSync(join(f.outbound, '预览 one.png'), 'unrelated');
    writeFileSync(join(f.outbound, 'opaque-a.png'), 'changed after snapshot');
    const artifacts = new PluginResultArtifactStore({ dataDir: join(f.home, 'data') });
    const artifact = artifacts.create({ pluginId: 'reference-reporter', delivery,
      ownerUnionId: 'on_fixture', larkAppId: 'cli_fixture', sessionId: 'session_fixture', turnId: 'om_fixture' });
    expect(() => artifacts.redeem(artifact.viewToken, 'on_other')).toThrow(/access_denied/);
    const manifest = artifacts.redeem(artifact.viewToken, 'on_fixture');
    const files = manifest.files.map((_, index) => artifacts.readFile(manifest, index));
    expect(files[0]).toMatchObject({ name: '预览 one.png', data: png });
    const context = { appId: 'cli_fixture', pluginId: 'reference-reporter', sessionId: 'session_fixture',
      turnId: 'om_fixture', ownerUnionId: 'on_fixture', chatId: 'oc_fixture' };
    const store = new ProtectedResultStore(join(f.home, 'data'));
    let card = ''; let image = 0;
    const uploadImage = vi.fn(async (data: Buffer) => {
      expect(data).toEqual(png);
      return ['img_v3_referenced', 'img_v3_trailing'][image++];
    });
    const upload = vi.fn(async () => 'file_unexpected');
    await deliverProtectedResult({ store, context, deliveryId: delivery.deliveryId,
      markdown: artifacts.readSummary(manifest)!, files, assertAuthority: () => {}, upload, uploadImage,
      send: async (content, type) => { expect(type).toBe('interactive'); card = content; return 'om_layout'; },
      render: (markdown, imageKeys) => buildCanonicalFinalReplyCard({ markdown, imageKeys, localHomeLinkMode: 'disabled' }),
    });
    expect(upload).not.toHaveBeenCalled();
    expect(uploadImage).toHaveBeenCalledTimes(2);
    expect(card.indexOf('BEFORE')).toBeLessThan(card.indexOf('img_v3_referenced'));
    expect(card.indexOf('img_v3_referenced')).toBeLessThan(card.indexOf('AFTER'));
    expect(card.indexOf('AFTER')).toBeLessThan(card.indexOf('img_v3_trailing'));
    expect(card.match(/img_v3_referenced/g)).toHaveLength(1);
    expect(card).not.toContain('outputs/');
    expect(store.status(context, delivery.deliveryId)).toMatchObject({ status: 'delivered' });
    // Stored artifact integrity remains authoritative even for named aliases.
    writeFileSync(artifacts.filePath(manifest, 0).path, 'tampered');
    expect(() => artifacts.readFile(manifest, 0)).toThrow(/integrity_failed/);
  });

  it('preserves the ordinary send placeholder path and unreferenced-image fallback', () => {
    const body = JSON.stringify(buildImageCardElements('BEFORE\n\n![preview](img:0)\n\nAFTER',
      ['img_v3_referenced', 'img_v3_trailing']));
    expect(body.indexOf('BEFORE')).toBeLessThan(body.indexOf('img_v3_referenced'));
    expect(body.indexOf('img_v3_referenced')).toBeLessThan(body.indexOf('AFTER'));
    expect(body.indexOf('AFTER')).toBeLessThan(body.indexOf('img_v3_trailing'));
  });

  it('keeps missing-name compatibility without guessing an original name or ambiguous alias', () => {
    const f = fixture();
    const legacy = f.parse([{ path: 'opaque-a.png' }]);
    expect(legacy.files?.[0].name).toBe('opaque-a.png');
    const names = f.parse([{ path: 'opaque-a.png', name: 'same.png' }, { path: 'opaque-b.png', name: 'same.png' }])
      .files!.map(file => file.name);
    const markdown = 'BEFORE\n\n![preview](same.png)\n\nAFTER';
    expect(placeProtectedResultImages(markdown, names)).toBe(markdown);
    const card = buildCanonicalFinalReplyCard({ markdown: placeProtectedResultImages(markdown, names),
      imageKeys: ['img_v3_first', 'img_v3_second'] });
    expect(card.indexOf('AFTER')).toBeLessThan(card.indexOf('img_v3_first'));
    expect(card.indexOf('img_v3_first')).toBeLessThan(card.indexOf('img_v3_second'));
  });

  it.each([null, 5, {}, '', ' ', '.', '..', 'end.', ' leading.png', 'trailing.png ',
    '../escape.png', '/absolute.png', 'dir/name.png', 'dir\\name.png', 'C:relative.png',
    'bad\u0000.png', 'bad\n.png', 'bad\u202e.png', '<tag>.png', 'pipe|name.png', 'wild*.png',
    'question?.png', 'quote".png', 'a'.repeat(181), '图'.repeat(90) + '.png',
  ])('rejects an unsafe explicit alias without consuming the source: %j', name => {
    const f = fixture();
    expect(() => f.parse([{ path: 'opaque-a.png', name }])).toThrow(/invalid_host_delivery_file_name/);
    expect(existsSync(join(f.outbound, 'opaque-a.png'))).toBe(true);
  });

  it('keeps paths, symlinks and byte limits authoritative when a safe alias is supplied', () => {
    const f = fixture();
    const outside = join(f.home, 'outside.png'); writeFileSync(outside, png);
    symlinkSync(outside, join(f.outbound, 'linked.png'));
    expect(() => f.parse([{ path: outside, name: 'safe.png' }])).toThrow(/outside_plugin_home/);
    expect(() => f.parse([{ path: 'linked.png', name: 'safe.png' }])).toThrow(/file_type|outside_plugin_home/);
    symlinkSync(f.home, join(f.outbound, 'linked-dir'));
    expect(() => f.parse([{ path: 'linked-dir/outside.png', name: 'safe.png' }])).toThrow(/outside_plugin_home/);
    truncateSync(join(f.outbound, 'opaque-a.png'), MAX_TRUSTED_DELIVERY_FILE_BYTES + 1);
    expect(() => f.parse([{ path: 'opaque-a.png', name: 'safe.png' }])).toThrow(/file_too_large/);
    for (const name of ['opaque-a.png', 'opaque-b.png', 'opaque-c.png']) {
      truncateSync(join(f.outbound, name), Math.ceil(MAX_TRUSTED_DELIVERY_TOTAL_BYTES / 3) + 1);
    }
    expect(() => f.parse(['opaque-a.png', 'opaque-b.png', 'opaque-c.png'].map(path => ({ path, name: path }))))
      .toThrow(/files_too_large/);
    expect(existsSync(outside)).toBe(true);
  });
});
