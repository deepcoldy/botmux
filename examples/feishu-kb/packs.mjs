import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const NODE_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const DEFAULT_WIKI_BASE_URL = 'https://feishu.cn/wiki';

const REDACTION_RULES = [
  [/\b(authorization)\s*[:=]\s*(?:bearer\s+)?[A-Za-z0-9._~+/=-]{12,}/gi, '$1: [REDACTED]'],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]'],
  [/\b(api[_-]?key|app[_-]?secret|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?[^\s"'`,;]{8,}["']?/gi, '$1=[REDACTED]'],
  [/([?&](?:X-Tos-Signature|X-Amz-Signature|Signature|token|sig|auth_key)=)[^&\s)]+/gi, '$1[REDACTED]'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]'],
];

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function sanitizeMarkdown(text) {
  let out = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (const [pattern, replacement] of REDACTION_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function formatTimestampIso(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return '';
  const text = String(raw).trim();
  if (!text) return '';
  if (/^\d{9,13}$/.test(text)) {
    const num = Number(text);
    const ms = num >= 1e11 ? num : num * 1000;
    if (ms >= 946684800000 && ms < 4102444800000) {
      return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    return '';
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().replace(/\.\d{3}Z$/, 'Z') : '';
}

export function atomicSymlink(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  const leaf = linkPath.split(sep).pop() || 'current';
  const tmp = join(dirname(linkPath), `.${leaf}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    symlinkSync(target, tmp);
    renameSync(tmp, linkPath);
  } finally {
    try {
      if (lstatSync(tmp)) rmSync(tmp, { force: true });
    } catch {
      // already renamed
    }
  }
}

// Operator-tunable bounds must be finite integers; a NaN would silently disable
// the document/byte caps and distort snapshot retention slicing.
function positiveIntConfig(value, fallback, field, min) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${field}: expected an integer >= ${min}, got ${String(value)}`);
  }
  return n;
}

export function normalizeConfig(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
    throw new Error('Knowledge Pack config must be a JSON object');
  }
  if (rawCfg.schema_version !== 1) {
    throw new Error('Unsupported schema_version (expected 1)');
  }
  const identity = rawCfg.identity || 'bot';
  if (!['bot', 'user'].includes(identity)) {
    throw new Error('identity must be "bot" or "user"');
  }
  const allowedTypes = Array.isArray(rawCfg.allowed_obj_types) && rawCfg.allowed_obj_types.length
    ? rawCfg.allowed_obj_types
    : ['docx'];
  if (allowedTypes.some(t => t !== 'docx')) {
    throw new Error('Only "docx" objects may be synced into read-only Knowledge Packs');
  }
  const rawPacks = rawCfg.packs;
  if (!Array.isArray(rawPacks) || rawPacks.length === 0) {
    throw new Error('At least one pack is required in "packs"');
  }

  const wikiBaseUrl = String(rawCfg.wiki_base_url || DEFAULT_WIKI_BASE_URL).replace(/\/+$/, '');
  const seenIds = new Set();
  const packs = [];
  const sources = [];

  for (const pack of rawPacks) {
    if (!pack || typeof pack !== 'object') throw new Error('Invalid pack entry');
    const id = String(pack.id || '').trim();
    if (!PACK_ID_RE.test(id)) throw new Error(`Invalid pack id: ${id}`);
    if (seenIds.has(id)) throw new Error(`Duplicate pack id: ${id}`);
    seenIds.add(id);

    const label = String(pack.label || id).trim();
    const authorityNote = String(pack.authority_note || '').trim();
    const larkProfile = pack.lark_profile ? String(pack.lark_profile).trim() : null;
    if (larkProfile && !PROFILE_RE.test(larkProfile)) {
      throw new Error(`Invalid lark_profile on pack ${id}: ${larkProfile}`);
    }
    const spaceId = pack.space_id !== undefined ? String(pack.space_id).trim() : String(rawCfg.space_id || '').trim();
    const referenceOnly = Boolean(pack.reference_only);
    const mediaEnrichment = pack.media_enrichment !== false;
    const packSources = Array.isArray(pack.sources) ? pack.sources : [];
    if (packSources.length === 0) {
      throw new Error(`Pack "${id}" must contain at least one source`);
    }

    const normalizedPackSources = [];
    for (const rawSrc of packSources) {
      const token = String(rawSrc?.node_token || '').trim();
      if (!NODE_TOKEN_RE.test(token)) throw new Error(`Invalid node_token in pack ${id}: ${token}`);
      const srcProfile = rawSrc?.lark_profile ? String(rawSrc.lark_profile).trim() : larkProfile;
      if (srcProfile && !PROFILE_RE.test(srcProfile)) {
        throw new Error(`Invalid lark_profile on source ${token}: ${srcProfile}`);
      }
      const src = {
        pack_id: id,
        pack_label: label,
        authority_note: String(rawSrc.authority_note || authorityNote).trim(),
        space_id: String(rawSrc.space_id || spaceId).trim(),
        node_token: token,
        title: String(rawSrc.title || token).trim(),
        // Config-supplied URLs may carry signed query secrets (token /
        // X-Amz-Signature); redact at this normalization chokepoint so the
        // value reaching frontmatter, INDEX.md and manifest.json is clean.
        url: sanitizeMarkdown(String(rawSrc.url || `${wikiBaseUrl}/${token}`).trim()),
        usage: String(rawSrc.usage || '').trim(),
        expand_children: Boolean(rawSrc.expand_children),
        max_depth: Math.max(1, Math.min(3, Number(rawSrc.max_depth || 2))),
        reference_only: rawSrc.reference_only !== undefined ? Boolean(rawSrc.reference_only) : referenceOnly,
        lark_profile: srcProfile || (rawCfg.lark_profile ? String(rawCfg.lark_profile).trim() : null),
      };
      normalizedPackSources.push(src);
      sources.push(src);
    }

    packs.push({
      id,
      label,
      authority_note: authorityNote,
      space_id: spaceId,
      lark_profile: larkProfile,
      media_enrichment: mediaEnrichment,
      reference_only: referenceOnly,
      source_count: normalizedPackSources.length,
      sources: normalizedPackSources,
    });
  }

  return {
    schema_version: 1,
    identity,
    lark_cli: String(rawCfg.lark_cli || 'lark-cli'),
    lark_profile: rawCfg.lark_profile ? String(rawCfg.lark_profile).trim() : '',
    wiki_base_url: wikiBaseUrl,
    space_id: String(rawCfg.space_id || '').trim(),
    space_name: String(rawCfg.space_name || rawCfg.space_id || 'Feishu Knowledge').trim(),
    snapshot_root: String(rawCfg.snapshot_root || ''),
    keep_snapshots: positiveIntConfig(rawCfg.keep_snapshots, 5, 'keep_snapshots', 1),
    allowed_obj_types: ['docx'],
    max_documents: positiveIntConfig(rawCfg.max_documents, 80, 'max_documents', 1),
    max_doc_bytes: positiveIntConfig(rawCfg.max_doc_bytes, 524288, 'max_doc_bytes', 4096),
    max_total_bytes: positiveIntConfig(rawCfg.max_total_bytes, 8388608, 'max_total_bytes', 16384),
    media_enrichment: rawCfg.media_enrichment && typeof rawCfg.media_enrichment === 'object'
      ? { ...rawCfg.media_enrichment }
      : { enabled: false },
    packs,
    sources,
  };
}

export function renderIndexMarkdown({
  docs,
  skipped = [],
  syncedAt,
  digest,
  spaceName,
  packs = [],
  profileName = null,
  mountedPacks = null,
}) {
  const titleSuffix = profileName ? ` · \`${profileName}\` Profile` : '';
  const lines = [
    `# Feishu Knowledge Index (Read-Only Snapshot${titleSuffix})`,
    '',
    `- Synced at (UTC): ${syncedAt}`,
    `- Space: ${spaceName}`,
    `- Snapshot digest: \`${String(digest || '').slice(0, 16)}\` (${docs.length} docs, ${skipped.length} skipped)`,
  ];
  if (mountedPacks && mountedPacks.length) {
    lines.push(`- Mounted packs: \`${mountedPacks.join(', ')}\``);
  }
  lines.push(
    '- Usage rules: Read relevant entries on demand; respect each pack\'s authority note and document update date; never auto-mention contacts from reference-only directories.',
    '',
  );

  const packById = new Map(packs.map(p => [p.id, p]));
  const grouped = new Map();
  for (const doc of docs) {
    const pid = doc.pack_id || doc.category || 'default';
    if (!grouped.has(pid)) grouped.set(pid, []);
    grouped.get(pid).push(doc);
  }

  for (const [pid, items] of grouped.entries()) {
    const meta = packById.get(pid);
    const label = meta?.label || items[0]?.pack_label || pid;
    const note = meta?.authority_note || items.find(i => i.authority_note)?.authority_note || '';
    lines.push(`## ${label} (\`${pid}\`)`);
    if (note) lines.push(`> Authority: ${note}`);
    lines.push('');
    for (const item of items) {
      const refNote = item.reference_only ? ' (reference only, do not mention)' : '';
      const freshParts = [];
      if (item.updated_at) freshParts.push(`updated ${String(item.updated_at).slice(0, 10)}`);
      if (item.revision_id) freshParts.push(`rev ${item.revision_id}`);
      const fresh = freshParts.length ? ` (${freshParts.join(', ')})` : '';
      const usage = item.usage ? ` — ${item.usage}` : '';
      lines.push(`- [${item.title}](${item.relative_path})${refNote}${fresh}${usage} ([Wiki](${item.url}))`);
    }
    lines.push('');
  }

  if (skipped.length && !profileName) {
    lines.push('## Skipped Nodes', '');
    for (const s of skipped) {
      lines.push(`- \`${s.node_token}\` ${s.title || ''}: \`${s.reason}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function mountPacksView({ snapshotRoot, targetDir, packIds = null, profileName = null }) {
  const pointer = join(snapshotRoot, 'current');
  if (!existsSync(pointer)) {
    throw new Error(`No synced snapshot found at ${pointer}; run "feishu-kb sync" first`);
  }
  const resolved = realpathSync(pointer);
  const manifestPath = join(resolved, 'manifest.json');
  const sourceDocsRoot = join(resolved, 'feishu');
  if (!existsSync(manifestPath) || !existsSync(sourceDocsRoot)) {
    throw new Error('Synced knowledge snapshot is incomplete');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const wantedSet = packIds !== null && packIds !== undefined ? new Set(packIds) : null;
  if (wantedSet?.size === 0) throw new Error('Pack selection must not be empty');
  const allPacks = Array.isArray(manifest.packs) ? manifest.packs : [];
  if (wantedSet) {
    const available = new Set(allPacks.map(p => p.id));
    const unknown = [...wantedSet].filter(id => !available.has(id));
    if (unknown.length) throw new Error(`Unknown Knowledge Pack id(s): ${unknown.join(', ')}`);
  }
  const allDocs = Array.isArray(manifest.documents) ? manifest.documents : [];
  const selected = wantedSet
    ? allDocs.filter(d => wantedSet.has(d.pack_id || d.category))
    : allDocs;
  const selectedPacks = wantedSet
    ? allPacks.filter(p => wantedSet.has(p.id))
    : allPacks;

  const absTarget = resolve(targetDir);
  if (existsSync(absTarget)) {
    const stat = lstatSync(absTarget);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Mount target must be a real directory, not a symlink or file');
    }
    if (readdirSync(absTarget).length > 0) {
      let previous = null;
      try {
        previous = JSON.parse(readFileSync(join(absTarget, 'manifest.json'), 'utf8'));
      } catch {
        // Unrecognized non-empty directories are never replaced.
      }
      if (previous?.kind !== 'feishu-kb-mounted-view') {
        throw new Error('Refusing to replace a non-Feishu-Knowledge-Pack directory');
      }
    }
  }
  const staging = `${absTarget}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
  mkdirSync(staging, { recursive: true });
  try {
    const resolvedSrcRoot = realpathSync(sourceDocsRoot);
    for (const doc of selected) {
      const srcFile = realpathSync(join(sourceDocsRoot, doc.relative_path));
      const rel = relative(resolvedSrcRoot, srcFile);
      if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) {
        throw new Error(`Unsafe document path: ${doc.relative_path}`);
      }
      const dstFile = join(staging, doc.relative_path);
      mkdirSync(dirname(dstFile), { recursive: true });
      copyFileSync(srcFile, dstFile);
      chmodSync(dstFile, 0o444);
    }
    const contentEntries = selected
      .map(d => ({ relative_path: d.relative_path, sha256: d.sha256, title: d.title }))
      .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
    const mountDigest = sha256(JSON.stringify({
      profile: profileName || null,
      packs: wantedSet ? [...wantedSet].sort() : null,
      docs: contentEntries,
    }));
    const indexMd = renderIndexMarkdown({
      docs: selected,
      skipped: [],
      syncedAt: manifest.synced_at || '',
      digest: mountDigest,
      spaceName: manifest.space_name || manifest.space_id || 'Feishu Knowledge',
      packs: selectedPacks,
      profileName,
      mountedPacks: wantedSet ? [...wantedSet] : selectedPacks.map(p => p.id),
    });
    writeFileSync(join(staging, 'INDEX.md'), indexMd, { encoding: 'utf8', mode: 0o444 });
    const mountedManifest = {
      schema_version: 1,
      kind: 'feishu-kb-mounted-view',
      profile: profileName || null,
      mounted_packs: wantedSet ? [...wantedSet] : selectedPacks.map(p => p.id),
      snapshot_id: mountDigest.slice(0, 16),
      bundle_digest: mountDigest,
      source_bundle_digest: manifest.bundle_digest,
      synced_at: manifest.synced_at || '',
      space_id: manifest.space_id || '',
      space_name: manifest.space_name || '',
      document_count: selected.length,
      packs: selectedPacks,
      documents: selected,
    };
    writeFileSync(
      join(staging, 'manifest.json'),
      JSON.stringify(mountedManifest, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o444 },
    );

    mkdirSync(dirname(absTarget), { recursive: true });
    const backup = `${absTarget}.backup-${process.pid}-${randomUUID().slice(0, 8)}`;
    const hadPrevious = existsSync(absTarget);
    if (hadPrevious) renameSync(absTarget, backup);
    try {
      renameSync(staging, absTarget);
    } catch (err) {
      if (hadPrevious && existsSync(backup)) renameSync(backup, absTarget);
      throw err;
    }
    if (hadPrevious) {
      try { rmSync(backup, { recursive: true, force: true }); } catch { /* previous view remains recoverable */ }
    }
    return {
      ok: true,
      target_dir: absTarget,
      index_path: join(absTarget, 'INDEX.md'),
      profile: profileName || null,
      mounted_packs: mountedManifest.mounted_packs,
      document_count: selected.length,
      bundle_digest: mountDigest,
    };
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

export function searchMountedKnowledge({ kbDir, query, packId = null, maxMatches = 20 }) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) throw new Error('query must be non-empty');
  const root = realpathSync(kbDir);
  const manifestPath = join(root, 'manifest.json');
  let docs = [];
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    docs = Array.isArray(manifest.documents) ? manifest.documents : [];
  } else {
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'INDEX.md') {
          const rel = relative(root, full);
          docs.push({ relative_path: rel, pack_id: rel.split(sep)[0] || '', title: entry.name });
        }
      }
    };
    walk(root);
  }
  const hits = [];
  for (const doc of docs) {
    if (packId && (doc.pack_id || doc.category) !== packId) continue;
    const filePath = join(root, doc.relative_path);
    if (!existsSync(filePath)) continue;
    const lines = readFileSync(filePath, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push({
          pack_id: doc.pack_id || doc.category || '',
          title: doc.title || doc.relative_path,
          relative_path: doc.relative_path,
          line: i + 1,
          snippet: lines[i].trim().slice(0, 200),
        });
        if (hits.length >= maxMatches) return { query, count: hits.length, truncated: true, matches: hits };
      }
    }
  }
  return { query, count: hits.length, truncated: false, matches: hits };
}
