import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  atomicSymlink,
  formatTimestampIso,
  NODE_TOKEN_RE,
  normalizeConfig,
  renderIndexMarkdown,
  sanitizeMarkdown,
  sha256,
} from './packs.mjs';

const IMG_TAG_RE = /<img\b([^>]*)\/?>/gi;
const ATTR_RE = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const HEADING_RE = /^(?:#{1,4}\s+(.+)|<h[1-4][^>]*>(.*?)<\/h[1-4]>)\s*$/i;
const MEDIA_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
const VISION_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

function defaultRunner(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs || 45000,
    maxBuffer: 20 * 1024 * 1024,
    env: options.env || process.env,
    cwd: options.cwd,
  });
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function parseAttrs(str) {
  const out = {};
  for (const m of String(str || '').matchAll(ATTR_RE)) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : (m[3] || '');
  }
  return out;
}

export function extractMarkdownImages(markdown) {
  const seen = new Set();
  const out = [];
  let section = '';
  for (const line of String(markdown || '').split('\n')) {
    const hm = HEADING_RE.exec(line.trim());
    if (hm) {
      const h = (hm[1] || hm[2] || '').replace(/<[^>]+>/g, '').trim();
      if (h) section = h.slice(0, 120);
    }
    for (const m of line.matchAll(IMG_TAG_RE)) {
      const attrs = parseAttrs(m[1]);
      const token = (attrs.src || attrs.token || '').trim();
      if (!MEDIA_TOKEN_RE.test(token) || seen.has(token)) continue;
      seen.add(token);
      out.push({
        token,
        mime: (attrs.mime || 'image/png').trim().toLowerCase(),
        alt: (attrs.alt || '').trim().slice(0, 600),
        section,
      });
    }
  }
  return out;
}

export function annotateMarkdownWithMedia(markdown, mediaItems) {
  if (!mediaItems || !Object.keys(mediaItems).length) return markdown;
  return String(markdown || '').replace(IMG_TAG_RE, (full, attrStr) => {
    const attrs = parseAttrs(attrStr);
    const token = (attrs.src || attrs.token || '').trim();
    const rec = mediaItems[token];
    if (!rec || !rec.vision_summary) return full;
    return `${full}\n[KB Image token=${token}] ${rec.vision_summary}`;
  });
}

function runLarkJson(cfg, args, { profile, timeoutMs = 45000, runner = defaultRunner, env = process.env } = {}) {
  const fullArgs = [];
  const chosenProfile = profile || cfg.lark_profile || '';
  if (chosenProfile) fullArgs.push('--profile', chosenProfile);
  // Both commands default to JSON; docs +fetch rejects --format/--json outright.
  fullArgs.push(...args, '--as', cfg.identity);
  const proc = runner(cfg.lark_cli, fullArgs, { timeoutMs, env });
  if (proc.status !== 0) {
    throw new Error(`lark_cli_failed:${proc.status}`);
  }
  const data = JSON.parse(proc.stdout);
  if (!data || typeof data !== 'object' || data.ok === false) {
    throw new Error(`lark_api_error:${data?.error?.code || 'unknown'}`);
  }
  return data;
}

async function callVisionApi({
  baseUrl,
  apiKey,
  model,
  apiStyle = 'responses',
  imageBytes,
  mime,
  docTitle,
  section,
  alt,
  fetchImpl = fetch,
}) {
  const dataUrl = `data:${mime};base64,${imageBytes.toString('base64')}`;
  const prompt = [
    'Summarize this documentation screenshot concisely (100-200 characters, single plain-text paragraph):',
    '1. Identify the UI module, workflow step, or key state shown;',
    '2. Preserve exact visible labels, buttons, parameters, toggles, or error messages verbatim;',
    '3. Explain what action or behavior the image illustrates for downstream Q&A.',
    `Document title: ${docTitle}`,
    `Section: ${section || '(none)'}`,
    `Alt text hint: ${alt || '(none)'}`,
  ].join('\n');

  const trimmedBase = String(baseUrl).replace(/\/+$/, '');
  const useChat = apiStyle === 'chat_completions';
  const url = useChat ? `${trimmedBase}/chat/completions` : `${trimmedBase}/responses`;
  const body = useChat
    ? {
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: dataUrl } },
              { type: 'text', text: prompt },
            ],
          },
        ],
      }
    : {
        model,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_image', image_url: dataUrl },
              { type: 'input_text', text: prompt },
            ],
          },
        ],
      };

  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`vision_http_${resp.status}`);
  const payload = await resp.json();

  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return sanitizeMarkdown(payload.output_text).trim();
  }
  const chunks = [];
  for (const item of payload.output || []) {
    for (const block of item?.content || []) {
      if (typeof block?.text === 'string' && block.text.trim()) chunks.push(block.text.trim());
    }
  }
  if (chunks.length) return sanitizeMarkdown(chunks.join('\n')).trim();

  const choiceText = payload?.choices?.[0]?.message?.content;
  if (typeof choiceText === 'string' && choiceText.trim()) {
    return sanitizeMarkdown(choiceText).trim();
  }
  return '';
}

export async function syncKnowledgePacks(rawCfg, {
  dryRun = false,
  runner = defaultRunner,
  fetchImpl = fetch,
  env = process.env,
  now = new Date(),
} = {}) {
  const cfg = normalizeConfig(rawCfg);
  if (!cfg.snapshot_root) throw new Error('snapshot_root is required');
  const syncedAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');

  // 1. Discover target allowlisted docx documents across configured packs
  const targets = [];
  const skipped = [];
  // Dedup is scoped per pack: the same Wiki node may be declared in several
  // packs (e.g. a shared policy doc) and must be materialized under each
  // pack's path so per-profile mounts each see it.
  const seenTargets = new Set();

  const addTarget = item => {
    const key = `${item.pack_id}\u0000${item.node_token}`;
    if (seenTargets.has(key) || targets.length >= cfg.max_documents) return;
    seenTargets.add(key);
    targets.push(item);
  };

  const walkChildren = (parentSrc, parentToken, depth) => {
    if (depth > parentSrc.max_depth || targets.length >= cfg.max_documents) return;
    let pageToken = '';
    const nodes = [];
    try {
      for (let page = 0; page < 10; page += 1) {
        const args = ['wiki', '+node-list', '--space-id', parentSrc.space_id, '--parent-node-token', parentToken];
        if (pageToken) args.push('--page-token', pageToken);
        const res = runLarkJson(cfg, args, { profile: parentSrc.lark_profile, runner, env });
        const data = res.data || {};
        if (Array.isArray(data.nodes)) nodes.push(...data.nodes);
        if (!data.has_more || !data.page_token) break;
        pageToken = data.page_token;
      }
    } catch (err) {
      skipped.push({ node_token: parentToken, title: parentSrc.title, reason: err.message });
      return;
    }
    for (const child of nodes) {
      const tok = String(child.node_token || '');
      const objType = String(child.obj_type || '');
      // Node titles are remote content too: redact PII/secrets before they
      // reach frontmatter, manifest.json and INDEX.md.
      const title = sanitizeMarkdown(String(child.title || tok)).trim() || tok;
      if (!NODE_TOKEN_RE.test(tok)) continue;
      if (objType !== 'docx') {
        skipped.push({ node_token: tok, title, reason: `excluded_obj_type:${objType || 'unknown'}` });
        continue;
      }
      addTarget({
        ...parentSrc,
        node_token: tok,
        title,
        url: `${cfg.wiki_base_url}/${tok}`,
        parent_node_token: parentToken,
        updated_at: formatTimestampIso(child.obj_edit_time || child.node_create_time),
      });
      if (child.has_child && depth < parentSrc.max_depth) {
        walkChildren(parentSrc, tok, depth + 1);
      }
    }
  };

  for (const src of cfg.sources) {
    addTarget({ ...src, parent_node_token: null, updated_at: '' });
    if (src.expand_children && src.space_id) {
      walkChildren(src, src.node_token, 1);
    }
  }

  // 2. Fetch markdown bodies
  const rawDocs = [];
  for (const item of targets) {
    try {
      const res = runLarkJson(cfg, ['docs', '+fetch', '--doc', item.url || item.node_token, '--doc-format', 'markdown'], {
        profile: item.lark_profile,
        runner,
        env,
      });
      const payload = res.data || {};
      const doc = payload.document && typeof payload.document === 'object' ? payload.document : payload;
      const title = sanitizeMarkdown(String(doc.title || payload.title || item.title).trim()) || item.title;
      const markdown = sanitizeMarkdown(doc.markdown || doc.content || payload.markdown || payload.content || '').trim();
      const rev = doc.revision_id ?? payload.revision_id;
      const updated = formatTimestampIso(doc.obj_edit_time || doc.update_time || payload.obj_edit_time) || item.updated_at || '';
      rawDocs.push({
        item: { ...item, title, revision_id: rev !== undefined && rev !== null ? String(rev) : '', updated_at: updated },
        markdown,
      });
    } catch (err) {
      skipped.push({ node_token: item.node_token, title: item.title, reason: err.message });
    }
  }

  if (rawDocs.length === 0) {
    throw new Error('no_knowledge_documents_fetched');
  }

  // 3. Optional incremental multimodal image understanding (persisted by media token)
  const mediaCfg = cfg.media_enrichment || {};
  const mediaItems = {};
  const mediaSummary = { enabled: Boolean(mediaCfg.enabled), understood: 0, errors: 0 };
  if (mediaCfg.enabled && !dryRun) {
    const enabledPackSet = new Set(cfg.packs.filter(p => p.media_enrichment).map(p => p.id));
    const mediaRoot = String(mediaCfg.media_root || join(cfg.snapshot_root, 'media'));
    const filesDir = join(mediaRoot, 'files');
    const indexPath = join(mediaRoot, 'index.json');
    mkdirSync(filesDir, { recursive: true });
    const indexData = existsSync(indexPath)
      ? JSON.parse(readFileSync(indexPath, 'utf8'))
      : { schema_version: 1, items: {} };
    const itemsMap = indexData.items || {};
    const apiKeyEnv = String(mediaCfg.api_key_env || 'OPENAI_API_KEY');
    const apiKey = String(mediaCfg.api_key || env[apiKeyEnv] || '').trim();
    const baseUrl = String(mediaCfg.base_url || 'https://api.openai.com/v1').trim();
    const apiStyle = String(mediaCfg.api_style || 'responses').trim();
    const model = String(mediaCfg.model || '').trim();
    const maxNew = Math.max(1, Math.floor(Number.isFinite(Number(mediaCfg.max_new_per_sync)) ? Number(mediaCfg.max_new_per_sync) : 50));
    let processedNew = 0;

    for (const { item, markdown } of rawDocs) {
      if (!enabledPackSet.has(item.pack_id)) continue;
      for (const img of extractMarkdownImages(markdown)) {
        if (!VISION_MIMES.has(img.mime)) continue;
        const existing = itemsMap[img.token];
        if (existing?.vision_summary) {
          mediaItems[img.token] = existing;
          continue;
        }
        if (processedNew >= maxNew) continue;
        // Count every uncached image we actually process (download + summary),
        // including alt-only fallbacks, so max_new_per_sync bounds media-preview
        // downloads even when no vision model/credentials are configured.
        processedNew += 1;
        try {
          const ext = img.mime === 'image/jpeg' || img.mime === 'image/jpg' ? '.jpg' : img.mime === 'image/webp' ? '.webp' : '.png';
          const outFile = join(filesDir, `${img.token}${ext}`);
          if (!existsSync(outFile)) {
            const previewArgs = [];
            if (item.lark_profile) previewArgs.push('--profile', item.lark_profile);
            previewArgs.push('docs', '+media-preview', '--token', img.token, '--output', outFile, '--as', cfg.identity);
            const proc = runner(cfg.lark_cli, previewArgs, { timeoutMs: 45000, env });
            if (proc.status !== 0 || !existsSync(outFile)) throw new Error(`media_preview_failed:${proc.status}`);
          }
          const imgBytes = readFileSync(outFile);
          const visionReady = Boolean(apiKey && model);
          let summary = '';
          if (visionReady) {
            summary = await callVisionApi({
              baseUrl,
              apiKey,
              model,
              apiStyle,
              imageBytes: imgBytes,
              mime: img.mime,
              docTitle: item.title,
              section: img.section,
              alt: img.alt,
              fetchImpl,
            });
          } else {
            // Alt text is a free fallback for this snapshot's annotations only.
            // It must NOT be persisted as a vision_summary: doing so would poison
            // the media cache and permanently skip the real model once credentials
            // are configured later.
            summary = img.alt || '';
          }
          if (!summary) continue;
          if (visionReady) {
            const record = {
              token: img.token,
              mime: img.mime,
              file: `${img.token}${ext}`,
              sha256: sha256(imgBytes),
              doc_token: item.node_token,
              pack_id: item.pack_id,
              vision_model: model,
              vision_summary: summary,
              updated_at: syncedAt,
            };
            itemsMap[img.token] = record;
            mediaItems[img.token] = record;
            mediaSummary.understood += 1;
          } else {
            mediaItems[img.token] = { token: img.token, vision_summary: summary };
          }
        } catch {
          mediaSummary.errors += 1;
        }
      }
    }
    indexData.items = itemsMap;
    indexData.updated_at = syncedAt;
    const tmpIdx = `${indexPath}.${process.pid}.tmp`;
    writeFileSync(tmpIdx, JSON.stringify(indexData, null, 2) + '\n', 'utf8');
    renameSync(tmpIdx, indexPath);
  }

  // 4. Materialize documents and publish atomic snapshot
  const fetched = [];
  let totalBytes = 0;
  for (const { item, markdown } of rawDocs) {
    const enriched = annotateMarkdownWithMedia(markdown, mediaItems);
    // item.url stays raw for the fetch call (a signed query may be the access
    // reference lark-cli needs); sanitize only the copy persisted to outputs.
    const safeUrl = sanitizeMarkdown(item.url);
    const fmLines = [
      '---',
      `title: ${JSON.stringify(item.title)}`,
      `node_token: ${item.node_token}`,
      `pack_id: ${item.pack_id}`,
      `source_url: ${safeUrl}`,
      `reference_only: ${item.reference_only ? 'true' : 'false'}`,
    ];
    if (item.updated_at) fmLines.push(`updated_at: ${item.updated_at}`);
    if (item.revision_id) fmLines.push(`revision_id: ${item.revision_id}`);
    fmLines.push('---', '');
    let buf = Buffer.from(`${fmLines.join('\n')}\n${enriched}\n`, 'utf8');
    if (buf.byteLength > cfg.max_doc_bytes) {
      buf = Buffer.concat([buf.subarray(0, cfg.max_doc_bytes - 48), Buffer.from('\n\n<!-- truncated_by_max_doc_bytes -->\n')]);
    }
    if (totalBytes + buf.byteLength > cfg.max_total_bytes) {
      skipped.push({ node_token: item.node_token, title: item.title, reason: 'total_bytes_budget_exceeded' });
      continue;
    }
    totalBytes += buf.byteLength;
    const relPath = `${item.pack_id}/${item.node_token}.md`;
    fetched.push({
      meta: {
        ...item,
        url: safeUrl,
        category: item.pack_id,
        category_label: item.pack_label,
        relative_path: relPath,
        bytes: buf.byteLength,
        sha256: sha256(buf),
      },
      data: buf,
    });
  }

  // Empty-after-budget is a configuration error for both dry-run and real sync:
  // run this before the dry-run fork so `--dry-run` cannot report success for
  // a configuration that would publish zero documents (and so the real path
  // never switches `current` to an empty snapshot).
  if (fetched.length === 0) {
    throw new Error('all_documents_exceed_total_bytes_budget');
  }

  const contentEntries = fetched
    .map(f => ({ relative_path: f.meta.relative_path, sha256: f.meta.sha256, title: f.meta.title }))
    .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
  // Pack-level label/authority and per-source usage/authority are rendered into
  // INDEX.md/manifest but are not part of the document bytes; the snapshot digest
  // must cover them too, otherwise editing those semantics returns "unchanged"
  // and agents keep reading the old guidance. synced_at is excluded (it changes
  // on every run and must not force a new snapshot).
  const packsSummary = cfg.packs.map(({ sources: _sources, ...rest }) => rest);
  const semanticEntries = fetched
    .map(f => ({
      relative_path: f.meta.relative_path,
      usage: f.meta.usage || '',
      authority_note: f.meta.authority_note || '',
    }))
    .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
  const bundleDigest = sha256(JSON.stringify({
    docs: contentEntries,
    space_name: cfg.space_name,
    packs: packsSummary,
    semantics: semanticEntries,
  }));
  const snapshotId = bundleDigest.slice(0, 16);

  if (dryRun) {
    return {
      status: 'dry_run',
      snapshot_id: snapshotId,
      bundle_digest: bundleDigest,
      documents: fetched.length,
      skipped: skipped.length,
      total_bytes: totalBytes,
      packs: cfg.packs.map(p => ({ id: p.id, label: p.label, source_count: p.source_count })),
    };
  }

  const snapshotsDir = join(cfg.snapshot_root, 'snapshots');
  const pointer = join(cfg.snapshot_root, 'current');
  mkdirSync(snapshotsDir, { recursive: true });
  const targetDir = join(snapshotsDir, snapshotId);

  if (existsSync(join(targetDir, 'manifest.json'))) {
    const existing = JSON.parse(readFileSync(join(targetDir, 'manifest.json'), 'utf8'));
    if (existing.bundle_digest === bundleDigest) {
      atomicSymlink(targetDir, pointer);
      return {
        status: 'unchanged',
        snapshot_id: snapshotId,
        bundle_digest: bundleDigest,
        snapshot_path: targetDir,
        documents: fetched.length,
        skipped: skipped.length,
        media: mediaSummary,
      };
    }
  }

  const staging = join(snapshotsDir, `.staging-${snapshotId}-${process.pid}-${randomUUID().slice(0, 6)}`);
  const feishuDir = join(staging, 'feishu');
  mkdirSync(feishuDir, { recursive: true });
  try {
    const docsMeta = [];
    for (const { meta, data } of fetched) {
      const outPath = join(feishuDir, meta.relative_path);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, data);
      chmodSync(outPath, 0o444);
      docsMeta.push(meta);
    }
    const indexMd = renderIndexMarkdown({
      docs: docsMeta,
      skipped,
      syncedAt,
      digest: bundleDigest,
      spaceName: cfg.space_name,
      packs: packsSummary,
    });
    writeFileSync(join(feishuDir, 'INDEX.md'), indexMd, { encoding: 'utf8', mode: 0o444 });
    const manifest = {
      schema_version: 1,
      snapshot_id: snapshotId,
      bundle_digest: bundleDigest,
      synced_at: syncedAt,
      space_id: cfg.space_id,
      space_name: cfg.space_name,
      packs: packsSummary,
      media: mediaSummary,
      document_count: docsMeta.length,
      skipped_count: skipped.length,
      documents: docsMeta,
      skipped,
    };
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o444 });
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
    renameSync(staging, targetDir);
    atomicSymlink(targetDir, pointer);

    const allSnaps = readdirSync(snapshotsDir)
      .filter(name => !name.startsWith('.') && name !== snapshotId)
      .map(name => ({ name, full: join(snapshotsDir, name), mtime: statSync(join(snapshotsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of allSnaps.slice(Math.max(0, cfg.keep_snapshots - 1))) {
      rmSync(stale.full, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  return {
    status: 'updated',
    snapshot_id: snapshotId,
    bundle_digest: bundleDigest,
    snapshot_path: targetDir,
    documents: fetched.length,
    skipped: skipped.length,
    total_bytes: totalBytes,
    media: mediaSummary,
  };
}
