import { describe, expect, it } from 'vitest';
import scopeManifest from '../src/setup/lark-scopes.json' with { type: 'json' };
import { importScopeManifestForBrand, LARK_UNSUPPORTED_IMPORT_SCOPES, scopeImportFileNameForBrand } from '../src/utils/lark-scope-catalog.js';

describe('scopeImportFileNameForBrand', () => {
  it('飞书沿用历史路径，Lark 国际版使用独立品牌文件', () => {
    expect(scopeImportFileNameForBrand('feishu')).toBe('lark-scopes.json');
    expect(scopeImportFileNameForBrand('lark')).toBe('lark-scopes.lark.json');
    expect(scopeImportFileNameForBrand('lark')).not.toBe(scopeImportFileNameForBrand('feishu'));
  });
});

describe('importScopeManifestForBrand', () => {
  it('leaves the Feishu manifest exactly as bundled', () => {
    expect(importScopeManifestForBrand('feishu')).toEqual(scopeManifest);
  });

  it('drops the Lark-rejected items for a Lark tenant, keeping order', () => {
    const lark = importScopeManifestForBrand('lark');
    // Counted independently of the exclusion table, so dropping an entry from it fails here.
    expect(scopeManifest.scopes.tenant.length - lark.scopes.tenant.length).toBe(15);
    expect(scopeManifest.scopes.user.length - lark.scopes.user.length).toBe(10);
    for (const bucket of ['tenant', 'user'] as const) {
      const rejected = new Set(LARK_UNSUPPORTED_IMPORT_SCOPES[bucket]);
      expect(lark.scopes[bucket]).toEqual(scopeManifest.scopes[bucket].filter(name => !rejected.has(name)));
    }
  });

  it('does not mutate the bundled manifest', () => {
    const before = structuredClone(scopeManifest);
    importScopeManifestForBrand('lark');
    expect(scopeManifest).toEqual(before);
  });

  // A stale entry here would silently stop mattering; keep the table tied to the manifest.
  it('lists only names that the bundled manifest actually requests in that bucket', () => {
    for (const bucket of ['tenant', 'user'] as const) {
      for (const name of LARK_UNSUPPORTED_IMPORT_SCOPES[bucket]) {
        expect(scopeManifest.scopes[bucket], `${bucket}: ${name}`).toContain(name);
      }
    }
  });
});
