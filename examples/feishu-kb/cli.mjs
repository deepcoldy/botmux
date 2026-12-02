#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_WIKI_BASE_URL, mountPacksView, normalizeConfig, searchMountedKnowledge } from './packs.mjs';
import { syncKnowledgePacks } from './sync.mjs';

const BOOL_FLAGS = new Set(['dry-run', 'expand-children', 'reference-only', 'no-media', 'force']);

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected positional argument: ${token}`);
    const key = token.slice(2);
    if (BOOL_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for --${key}`);
    flags[key] = next;
    i += 1;
  }
  return flags;
}

function loadConfig(configPath) {
  if (!existsSync(configPath)) throw new Error(`Knowledge Pack config not found: ${configPath}`);
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

export async function runFeishuKbCommand(argv, { defaultConfigPath = '', cwd = process.cwd(), runner, fetchImpl, env } = {}) {
  const [subcmd, ...rest] = argv || [];
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    return [
      'Usage: feishu-kb <init|add|list|sync|mount|search> [options]',
      '',
      'Commands:',
      '  init    Create a declarative Knowledge Pack config file',
      '  add     Add a Feishu/Lark Wiki node to a pack',
      '  list    List configured packs and current snapshot metadata',
      '  sync    Sync allowlisted docx nodes (+ optional multimodal image understanding)',
      '  mount   Materialize a profile-scoped read-only KB directory (no symlinks)',
      '  search  Bounded local search over synced or mounted Knowledge Packs',
    ].join('\n');
  }

  const f = parseFlags(rest);
  const cfgPath = f.config || defaultConfigPath || process.env.BOTMUX_FEISHU_KB_CONFIG || join(cwd, 'feishu-kb.json');

  if (subcmd === 'init') {
    if (existsSync(cfgPath) && !f.force) {
      throw new Error(`Config already exists at ${cfgPath}; pass --force to overwrite`);
    }
    const wikiBase = String(f['wiki-base-url'] || DEFAULT_WIKI_BASE_URL).replace(/\/+$/, '');
    const token = f.token || 'REPLACE_WIKI_TOKEN';
    const template = {
      schema_version: 1,
      identity: 'bot',
      lark_cli: f['lark-cli'] || 'lark-cli',
      lark_profile: f.profile || '',
      wiki_base_url: wikiBase,
      space_id: f['space-id'] || '',
      space_name: f['space-name'] || 'Team Knowledge',
      snapshot_root: f['snapshot-root'] || join(dirname(cfgPath), '.feishu-kb'),
      keep_snapshots: 5,
      allowed_obj_types: ['docx'],
      media_enrichment: {
        enabled: false,
        api_style: 'responses',
        api_key_env: 'OPENAI_API_KEY',
        base_url: 'https://api.openai.com/v1',
        model: '',
      },
      packs: [
        {
          id: f.pack || 'product_manual',
          label: f.label || 'Product Manual',
          authority_note: f['authority-note'] || 'User-facing workflows follow this manual; code behavior follows live source code.',
          media_enrichment: !f['no-media'],
          sources: [
            {
              node_token: token,
              title: f.title || 'Example Document',
              url: f.url || `${wikiBase}/${token}`,
              usage: f.usage || 'Product capabilities and step-by-step usage guide',
              expand_children: Boolean(f['expand-children']),
            },
          ],
        },
      ],
    };
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify(template, null, 2) + '\n', 'utf8');
    return { ok: true, config_path: cfgPath };
  }

  if (subcmd === 'add') {
    if (!f.pack || !f.token) throw new Error('Require --pack <id> and --token <node_token>');
    const raw = loadConfig(cfgPath);
    const wikiBase = String(raw.wiki_base_url || DEFAULT_WIKI_BASE_URL).replace(/\/+$/, '');
    raw.packs = Array.isArray(raw.packs) ? raw.packs : [];
    let pack = raw.packs.find(p => p.id === f.pack);
    if (!pack) {
      pack = {
        id: f.pack,
        label: f.label || f.pack,
        authority_note: f['authority-note'] || '',
        media_enrichment: !f['no-media'],
        sources: [],
      };
      raw.packs.push(pack);
    }
    if (pack.sources.some(s => s.node_token === f.token)) {
      return { ok: true, status: 'already_present', pack: f.pack, node_token: f.token };
    }
    pack.sources.push({
      node_token: f.token,
      title: f.title || f.token,
      url: f.url || `${wikiBase}/${f.token}`,
      usage: f.usage || '',
      expand_children: Boolean(f['expand-children']),
      ...(f.profile ? { lark_profile: f.profile } : {}),
      ...(f['reference-only'] ? { reference_only: true } : {}),
    });
    normalizeConfig(raw);
    writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    return { ok: true, status: 'added', pack: f.pack, node_token: f.token, config_path: cfgPath };
  }

  if (subcmd === 'list') {
    const cfg = normalizeConfig(loadConfig(cfgPath));
    let current = null;
    const ptr = cfg.snapshot_root ? join(cfg.snapshot_root, 'current') : '';
    if (ptr && existsSync(ptr)) {
      const mfPath = join(realpathSync(ptr), 'manifest.json');
      if (existsSync(mfPath)) {
        const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
        current = {
          snapshot_id: mf.snapshot_id,
          synced_at: mf.synced_at,
          document_count: mf.document_count,
          skipped_count: mf.skipped_count,
          media: mf.media || null,
        };
      }
    }
    return {
      ok: true,
      config_path: cfgPath,
      packs: cfg.packs.map(({ sources: _s, ...p }) => p),
      current_snapshot: current,
    };
  }

  if (subcmd === 'sync') {
    const raw = loadConfig(cfgPath);
    const result = await syncKnowledgePacks(raw, {
      dryRun: Boolean(f['dry-run']),
      runner,
      fetchImpl,
      env,
    });
    return { ok: true, ...result };
  }

  if (subcmd === 'mount') {
    if (!f.target) throw new Error('Require --target <dir>');
    const cfg = normalizeConfig(loadConfig(cfgPath));
    const packIds = f.packs !== undefined ? f.packs.split(',').map(s => s.trim()).filter(Boolean) : null;
    return mountPacksView({
      snapshotRoot: cfg.snapshot_root,
      targetDir: f.target,
      packIds,
      profileName: f.profile || null,
    });
  }

  if (subcmd === 'search') {
    if (!f.query) throw new Error('Require --query <text>');
    let kbDir = f.dir;
    if (!kbDir) {
      const cfg = normalizeConfig(loadConfig(cfgPath));
      kbDir = join(cfg.snapshot_root, 'current/feishu');
    }
    const res = searchMountedKnowledge({
      kbDir,
      query: f.query,
      packId: f.pack || null,
      maxMatches: f.limit ? Number(f.limit) : 20,
    });
    return { ok: true, ...res };
  }

  throw new Error(`Unknown subcommand: ${subcmd}`);
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  try {
    const out = await runFeishuKbCommand(process.argv.slice(2));
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
